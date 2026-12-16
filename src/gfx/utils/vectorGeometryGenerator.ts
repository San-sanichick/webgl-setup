import { Matrix4 } from "./Matrix4";
import { ReservableStack } from "./stack";

import {
    determinant3x3,
    mult4x4Fast,
    multiply4x4By3x4
} from "./matrixUtils";



const EPSILON = 0.5e-11; // this is a bit overkill
const BIG_EPSILON = 1e-5;

const CURVE_CONVERSION_COEFF = 2 / 3;

const QUAD_K2 = 1 / 3;
const QUAD_K3 = 2 / 3;
const QUAD_L3 = 1 / 3;




type VectorGeometryRow = [x: number, y: number, k: number, l: number, m: number];

class Segment
{
    public x1: number;
    public y1: number;

    public x2: number;
    public y2: number;

    public cx1?: number;
    public cy1?: number;
    public cx2?: number;
    public cy2?: number;

    public sourceQuadratic = false;

    // Raw Loop-Blinn determinant coefficients. These are propagated through
    // subdivision algebraically instead of recomputing them from the
    // subdivided control points, which loses precision for tiny segments.
    public rawD1?: number;
    public rawD2?: number;
    public rawD3?: number;


    constructor(
        x1: number, y1: number,
        x2: number, y2: number,
        cx1?: number, cy1?: number,
        cx2?: number, cy2?: number,
    )
    {
        this.x1 = x1;
        this.y1 = y1;

        this.x2 = x2;
        this.y2 = y2;

        this.cx1 = cx1;
        this.cy1 = cy1;

        this.cx2 = cx2;
        this.cy2 = cy2;
    }

    public lengthSqr(): number
    {
        const dx = this.x2 - this.x1;
        const dy = this.y2 - this.y1;
        return dx * dx + dy * dy;
    }

    public isLine(): boolean
    {
        return this.cx1 === undefined
            && this.cy1 === undefined
            && this.cx2 === undefined
            && this.cy2 === undefined;
    }

    public isCubic(): boolean
    {
        return this.cx1 !== undefined
            && this.cy1 !== undefined
            && this.cx2 !== undefined
            && this.cy2 !== undefined;
    }

    public isQuadratic(): boolean
    {
        return this.cx1 !== undefined
            && this.cy1 !== undefined
            && this.cx2 === undefined
            && this.cy2 === undefined;
    }

    public quadraticToCubic(): void
    {
        console.assert(this.isQuadratic(), "Segment is either not a curve or is cubic already");

        const dx1 = (this.cx1! - this.x1) * CURVE_CONVERSION_COEFF;
        const dy1 = (this.cy1! - this.y1) * CURVE_CONVERSION_COEFF;

        const dx2 = (this.cx1! - this.x2) * CURVE_CONVERSION_COEFF;
        const dy2 = (this.cy1! - this.y2) * CURVE_CONVERSION_COEFF;

        this.cx1 = this.x1 + dx1;
        this.cy1 = this.y1 + dy1;
        this.cx2 = this.x2 + dx2;
        this.cy2 = this.y2 + dy2;
    }
}


const M3 = Object.freeze(new Matrix4([
     1,  0,  0, 0,
    -3,  3,  0, 0,
     3, -6,  3, 0,
    -1,  3, -3, 1,
]));


const MI3 = Object.freeze(new Matrix4([
    1,     0,     0, 0,
    1, 1 / 3,     0, 0,
    1, 2 / 3, 1 / 3, 0,
    1,     1,     1, 1,
]));



enum CubicType
{
    SERPENTINE,
    LOOP,
    CUSP1,
    CUSP2,
    LINE,
    QUADRATIC,
}


const F = new Matrix4();
let M = new Array<number>(12);


function boundsCheck(val: number, start: number, end: number): boolean
{
    return val >= BIG_EPSILON && (end - val) >= BIG_EPSILON && val > start && val < end;
}




/**
 * @see C. Loop & J. Blinn - Resolution Independent Curve Rendering
 * using Programmable Graphics Hardware
 * @see https://developer.nvidia.com/gpugems/gpugems3/part-iv-image-effects/chapter-25-rendering-vector-art-gpu
 */
export class VectorDataGenerator
{
    private segments: Segment[][];
    private lastPoint: [x: number, y: number];



    constructor()
    {
        this.segments = [[]];
        this.lastPoint = [0, 0];
    }

    public reset(): void
    {
        this.segments = [[]];
        this.lastPoint = [0, 0];
    }



    private getLastVector(): Segment[]
    {
        return this.segments.at(-1)!;
    }



    public moveTo(x: number, y: number): this
    {
        if (this.getLastVector().length !== 0)
        {
            this.segments.push([]);
        }

        this.lastPoint[0] = x;
        this.lastPoint[1] = y;

        return this;
    }

    public moveToRelative(dx: number, dy: number): this
    {
        if (this.getLastVector().length !== 0)
        {
            this.segments.push([]);
        }

        this.lastPoint[0] += dx;
        this.lastPoint[1] += dy;

        return this;
    }



    public lineTo(x: number, y: number): this
    {
        if (this.lastPoint[0] === x && this.lastPoint[1] === y)
        {
            return this;
        }

        const seg = new Segment(
            this.lastPoint[0],
            this.lastPoint[1],
            x,
            y,
        );

        this.getLastVector().push(seg);

        this.lastPoint[0] = x;
        this.lastPoint[1] = y;

        return this;
    }

    public lineToRelative(dx: number, dy: number): this
    {
        const x2 = this.lastPoint[0] + dx;
        const y2 = this.lastPoint[1] + dy;
        if (
            this.lastPoint[0] === x2 &&
            this.lastPoint[1] === y2
        )
        {
            return this;
        }

        const seg = new Segment(
            this.lastPoint[0],
            this.lastPoint[1],
            x2,
            y2,
        );
        this.getLastVector().push(seg);

        this.lastPoint[0] = x2;
        this.lastPoint[1] = y2;

        return this;
    }

    public horizontalTo(x: number): this
    {
        if (this.lastPoint[0] === x)
        {
            return this;
        }

        const seg = new Segment(
            this.lastPoint[0],
            this.lastPoint[1],
            x,
            this.lastPoint[1],
        );

        this.getLastVector().push(seg);

        this.lastPoint[0] = x;

        return this;
    }

    public horizontalToRelative(dx: number): this
    {
        const x2 = this.lastPoint[0] + dx;
        if (this.lastPoint[0] === x2)
        {
            return this;
        }

        const seg = new Segment(
            this.lastPoint[0],
            this.lastPoint[1],
            x2,
            this.lastPoint[1],
        );

        this.getLastVector().push(seg);

        this.lastPoint[0] = x2;

        return this;
    }

    public verticalTo(y: number): this
    {
        if (this.lastPoint[1] === y)
        {
            return this;
        }

        const seg = new Segment(
            this.lastPoint[0],
            this.lastPoint[1],
            this.lastPoint[0],
            y,
        );

        this.getLastVector().push(seg);

        this.lastPoint[1] = y;

        return this;
    }

    public vertivalToRelative(dy: number): this
    {
        const y2 = this.lastPoint[1] + dy;
        if (this.lastPoint[1] === y2)
        {
            return this;
        }

        const seg = new Segment(
            this.lastPoint[0],
            this.lastPoint[1],
            this.lastPoint[0],
            y2,
        );

        this.getLastVector().push(seg);

        this.lastPoint[1] = y2;

        return this;
    }


    public quadTo(x: number, y: number, cx: number, cy: number): this
    {
        const seg = new Segment(
            this.lastPoint[0],
            this.lastPoint[1],
            x,
            y,
            cx,
            cy,
        );

        seg.sourceQuadratic = true;
        seg.quadraticToCubic();

        this.getLastVector().push(seg);

        this.lastPoint[0] = x;
        this.lastPoint[1] = y;

        return this;
    }

    public quadToRelative(dx: number, dy: number, cdx: number, cdy: number): this
    {
        const seg = new Segment(
            this.lastPoint[0],
            this.lastPoint[1],
            this.lastPoint[0] + dx,
            this.lastPoint[1] + dy,
            this.lastPoint[0] + cdx,
            this.lastPoint[1] + cdy,
        );

        seg.sourceQuadratic = true;
        seg.quadraticToCubic();

        this.getLastVector().push(seg);

        this.lastPoint[0] += dx;
        this.lastPoint[1] += dy;

        return this;
    }

    public tQuadTo(x: number, y: number): this
    {
        const prev = this.getLastVector().at(-1);
        let cx = this.lastPoint[0];
        let cy = this.lastPoint[1];

        if (prev && prev.sourceQuadratic)
        {
            // Recover the original quadratic control point from the cubic
            // control point created by quadraticToCubic().
            const prevCx = 1.5 * prev.cx1! - 0.5 * prev.x1;
            const prevCy = 1.5 * prev.cy1! - 0.5 * prev.y1;

            cx = 2 * this.lastPoint[0] - prevCx;
            cy = 2 * this.lastPoint[1] - prevCy;
        }

        const seg = new Segment(
            this.lastPoint[0],
            this.lastPoint[1],
            x,
            y,
            cx,
            cy,
        );

        seg.sourceQuadratic = true;
        seg.quadraticToCubic();

        this.getLastVector().push(seg);

        this.lastPoint[0] = x;
        this.lastPoint[1] = y;

        return this;
    }

    public tQuadToRelative(dx: number, dy: number): this
    {
        const prev = this.getLastVector().at(-1);
        let cx = this.lastPoint[0];
        let cy = this.lastPoint[1];

        if (prev && prev.sourceQuadratic)
        {
            // Recover the original quadratic control point from the cubic
            // control point created by quadraticToCubic().
            const prevCx = 1.5 * prev.cx1! - 0.5 * prev.x1;
            const prevCy = 1.5 * prev.cy1! - 0.5 * prev.y1;

            cx = 2 * this.lastPoint[0] - prevCx;
            cy = 2 * this.lastPoint[1] - prevCy;
        }

        const seg = new Segment(
            this.lastPoint[0],
            this.lastPoint[1],
            this.lastPoint[0] + dx,
            this.lastPoint[1] + dy,
            cx,
            cy,
        );

        seg.sourceQuadratic = true;
        seg.quadraticToCubic();

        this.getLastVector().push(seg);

        this.lastPoint[0] += dx;
        this.lastPoint[1] += dy;

        return this;
    }


    public cubicTo(x: number, y: number, cx1: number, cy1: number, cx2: number, cy2: number): this
    {
        const seg = new Segment(
            this.lastPoint[0],
            this.lastPoint[1],
            x,
            y,
            cx1,
            cy1,
            cx2,
            cy2,
        );

        this.getLastVector().push(seg);

        this.lastPoint[0] = x;
        this.lastPoint[1] = y;
        return this;
    }

    public cubicToRelative(
        dx: number,
        dy: number,
        cdx1: number,
        cdy1: number,
        cdx2: number,
        cdy2: number,
    ): this
    {
        const seg = new Segment(
            this.lastPoint[0],
            this.lastPoint[1],
            this.lastPoint[0] + dx,
            this.lastPoint[1] + dy,
            this.lastPoint[0] + cdx1,
            this.lastPoint[1] + cdy1,
            this.lastPoint[0] + cdx2,
            this.lastPoint[1] + cdy2,
        );

        this.getLastVector().push(seg);

        this.lastPoint[0] += dx;
        this.lastPoint[1] += dy;
        return this;
    }


    public sCubicTo(x: number, y: number, cx2: number, cy2: number): this
    {
        const prev = this.getLastVector().at(-1);
        let cx1 = this.lastPoint[0];
        let cy1 = this.lastPoint[1];

        if (prev && prev.isCubic())
        {
            cx1 = 2 * this.lastPoint[0] - prev.cx2!;
            cy1 = 2 * this.lastPoint[1] - prev.cy2!;
        }


        const seg = new Segment(
            this.lastPoint[0],
            this.lastPoint[1],
            x,
            y,
            cx1,
            cy1,
            cx2,
            cy2,
        );

        this.getLastVector().push(seg);

        this.lastPoint[0] = x;
        this.lastPoint[1] = y;
        return this;
    }

    public sCubicToRelative(
        dx: number,
        dy: number,
        cdx2: number,
        cdy2: number,
    ): this
    {
        const prev = this.getLastVector().at(-1);
        let cx1 = this.lastPoint[0];
        let cy1 = this.lastPoint[1];

        if (prev && prev.isCubic())
        {
            cx1 = 2 * this.lastPoint[0] - prev.cx2!;
            cy1 = 2 * this.lastPoint[1] - prev.cy2!;
        }


        const seg = new Segment(
            this.lastPoint[0],
            this.lastPoint[1],
            this.lastPoint[0] + dx,
            this.lastPoint[1] + dy,
            cx1,
            cy1,
            this.lastPoint[0] + cdx2,
            this.lastPoint[1] + cdy2,
        );

        this.getLastVector().push(seg);

        this.lastPoint[0] += dx;
        this.lastPoint[1] += dy;
        return this;
    }


    public close(): this
    {
        const vector = this.getLastVector();
        const firstSegment = vector[0];

        if (!firstSegment)
        {
            // Closing an empty subpath is a no-op; the current point is
            // already the subpath's start point.
            return this;
        }

        const seg = new Segment(
            this.lastPoint[0],
            this.lastPoint[1],
            firstSegment.x1,
            firstSegment.y1,
        );

        vector.push(seg);

        this.segments.push([]);
        this.lastPoint[0] = firstSegment.x1;
        this.lastPoint[1] = firstSegment.y1;

        return this;
    }



    private static getCubicType(d1: number, d2: number, d3: number): CubicType
    {
        if (Math.abs(d1) >= EPSILON)
        {
            const discr = (3 * d2 * d2 - 4 * d1 * d3);

            if (Math.abs(discr) <= EPSILON)
                return CubicType.CUSP1;

            if (discr > 0)
                return CubicType.SERPENTINE;

            if (discr < 0)
                return CubicType.LOOP;
        }

        if (Math.abs(d1) <= EPSILON && Math.abs(d2) >= EPSILON)
            return CubicType.CUSP2;

        if (Math.abs(d1) <= EPSILON && Math.abs(d2) <= EPSILON && Math.abs(d3) >= EPSILON)
            return CubicType.QUADRATIC;

        return CubicType.LINE;
    }

    private static subdivideCurve(
        t: number,
        x1: number, y1: number,
        cx1: number, cy1: number,
        cx2: number, cy2: number,
        x2: number, y2: number,
    ): [Segment, Segment]
    {
        const diff = 1 - t;

        const Lx = diff * x1 + t * cx1;
        const Ly = diff * y1 + t * cy1;

        const Mx = diff * cx1 + t * cx2;
        const My = diff * cy1 + t * cy2;

        const Nx = diff * cx2 + t * x2;
        const Ny = diff * cy2 + t * y2;

        const Px = diff * Lx + t * Mx;
        const Py = diff * Ly + t * My;

        const Qx = diff * Mx + t * Nx;
        const Qy = diff * My + t * Ny;

        const Rx = diff * Px + t * Qx;
        const Ry = diff * Py + t * Qy;

        const seg1 = new Segment(x1, y1, Rx, Ry, Lx, Ly, Px, Py);
        const seg2 = new Segment(Rx, Ry, x2, y2, Qx, Qy, Nx, Ny);
        return [
            seg1,
            seg2,
        ];
    }


    private subdivideSegment(
        segment: Segment,
        segmentIndex: number,

        vector: Segment[],
        vectorIndex: number,

        ratio1: number,
        ratio2: number,
    ): boolean
    {
        const split = (t: number): boolean =>
        {
            const segments = VectorDataGenerator.subdivideCurve(
                t,
                segment.x1, segment.y1,
                segment.cx1!, segment.cy1!,
                segment.cx2!, segment.cy2!,
                segment.x2, segment.y2,
            );

            const d1 = segment.rawD1!;
            const d2 = segment.rawD2!;
            const d3 = segment.rawD3!;

            const leftH = t;
            const rightH = 1 - t;

            // The cubic's parameter transforms as s = t * u for the left
            // child and s = t + (1 - t) * u for the right child. Transform
            // the determinant coefficients algebraically to avoid the
            // catastrophic cancellation of recomputing them from the very
            // close subdivided control points.
            segments[0].rawD1 = leftH ** 5 * d1;
            segments[0].rawD2 = leftH ** 4 * d2;
            segments[0].rawD3 = leftH ** 3 * d3;

            segments[1].rawD1 = rightH ** 5 * d1;
            segments[1].rawD2 = rightH ** 4 * (d2 - 2 * t * d1);
            segments[1].rawD3 = rightH ** 3 * (d3 - 3 * t * d2 + 3 * t * t * d1);

            vector.splice(segmentIndex + 1, 0, ...segments);

            return true;
        };

        if (boundsCheck(ratio1, 0, 1))
        {
            return split(ratio1);
        }

        if (boundsCheck(ratio2, 0, 1))
        {
            return split(ratio2);
        }

        return false;
    }


    public buildGeometry(): VectorGeometryRow[][]
    {
        const rows: VectorGeometryRow[][] = [];

        for (let i = 0; i < this.segments.length; i++)
        {
            const vector = this.segments[i];
            if (vector.length === 0) continue;

            {
                for (let j = 0; j < vector.length; j++)
                {
                    const segment = vector[j];
                    if (segment.isLine()) continue;
                    if (!segment.isCubic()) continue;

                    // --- calculate determinants, if not already transformed
                    let rawD1 = segment.rawD1;
                    let rawD2 = segment.rawD2;
                    let rawD3 = segment.rawD3;

                    if (
                        rawD1 === undefined ||
                        rawD2 === undefined ||
                        rawD3 === undefined
                    )
                    {
                        // get power basis
                        const B = [
                            segment.x1  , segment.y1  , 1,
                            segment.cx1!, segment.cy1!, 1,
                            segment.cx2!, segment.cy2!, 1,
                            segment.x2  , segment.y2  , 1,
                        ];

                        const out = multiply4x4By3x4(M3.elements, B);

                        const x1 = out[0];
                        const y1 = out[1];
                        const w1 = out[2];

                        const x2 = out[3];
                        const y2 = out[4];
                        const w2 = out[5];

                        const x3 = out[6];
                        const y3 = out[7];
                        const w3 = out[8];

                        const x4 = out[9];
                        const y4 = out[10];
                        const w4 = out[11];

                        rawD1 = -determinant3x3(
                            x4, y4, w4,
                            x3, y3, w3,
                            x1, y1, w1,
                        );
                        rawD2 = determinant3x3(
                            x4, y4, w4,
                            x2, y2, w2,
                            x1, y1, w1,
                        );
                        rawD3 = -determinant3x3(
                            x3, y3, w3,
                            x2, y2, w2,
                            x1, y1, w1,
                        );

                        segment.rawD1 = rawD1;
                        segment.rawD2 = rawD2;
                        segment.rawD3 = rawD3;
                    }

                    const l = Math.sqrt(
                        rawD1 * rawD1 + rawD2 * rawD2 + rawD3 * rawD3
                    );

                    if (!Number.isFinite(l) || l === 0)
                    {
                        rows.push(
                            [
                                [segment.x1 - 2, segment.y1 - 2, 0, 0, 0],
                                [segment.x2 - 2, segment.y2 - 2, 0, 0, 0],
                            ]
                        );

                        continue;
                    }

                    let d1 = rawD1 / l;
                    let d2 = rawD2 / l;
                    let d3 = rawD3 / l;
                    // ---

                    // get curve type
                    const cubicType = VectorDataGenerator.getCubicType(d1, d2, d3);

                    // --- calculate F
                    switch(cubicType)
                    {
                        // these two cases work out to be the same, mathematically
                        case CubicType.CUSP1:
                        case CubicType.SERPENTINE:
                        {
                            const sqrt13 = 1 / Math.sqrt(3);
                            // A cusp has a zero discriminant. Clamp the
                            // radicand as floating point can leave it slightly
                            // negative, which would otherwise produce NaN.
                            const sqrt = cubicType === CubicType.CUSP1
                                ? 0
                                : Math.sqrt(Math.max(0, 3 * d2 * d2 - 4 * d1 * d3));

                            let tl = d2 + (sqrt13 * sqrt);
                            let sl = 2 * d1;
                            const l1 = Math.sqrt(tl * tl + sl * sl);
                            tl /= l1;
                            sl /= l1;

                            let tm = d2 - (sqrt13 * sqrt);
                            let sm = 2 * d1;
                            const l2 = Math.sqrt(tm * tm + sm * sm);
                            tm /= l2;
                            sm /= l2;

                            let ratio1 = tl / sl;
                            let ratio2 = tm / sm;

                            // NOTE: 2005 article AND GPU Gems only mention subdivision of
                            // curves in the context of Loops and their artifacts.
                            // But other curves might also need to be subdivided
                            // from what I've found
                            if (this.subdivideSegment(segment, j, vector, i, ratio1, ratio2))
                            {
                                this.segments[i].splice(j, 1);
                                j--;
                                continue;
                            }

                            const m00 = tl * tm;
                            const m01 = tl * tl * tl;
                            const m02 = tm * tm * tm;

                            const m10 = -(sm * tl) - (sl * tm);
                            const m11 = -(3 * sl * tl * tl);
                            const m12 = -(3 * sm * tm * tm);

                            const m20 = sl * sm;
                            const m21 = 3 * sl * sl * tl;
                            const m22 = 3 * sm * sm * tm;

                            const m31 = -(sl * sl * sl);
                            const m32 = -(sm * sm * sm);

                            F.set(
                                m00, m01, m02, 1,
                                m10, m11, m12, 0,
                                m20, m21, m22, 0,
                                  0, m31, m32, 0,
                            );

                            M = mult4x4Fast(F.elements, MI3.elements);

                            break;
                        }
                        case CubicType.LOOP:
                        {
                            const sqrt = Math.sqrt(Math.max(0, 4 * d1 * d3 - 3 * d2 * d2));

                            let td = d2 + sqrt;
                            let sd = 2 * d1;
                            const l1 = Math.sqrt(td * td + sd * sd);
                            td /= l1;
                            sd /= l1;

                            let te = d2 - sqrt;
                            let se = 2 * d1;
                            const l2 = Math.sqrt(te * te + se * se);
                            te /= l2;
                            se /= l2;

                            let ratio1 = td / sd;
                            let ratio2 = te / se;

                            if (this.subdivideSegment(segment, j, vector, i, ratio1, ratio2))
                            {
                                this.segments[i].splice(j, 1);
                                j--;
                                continue;
                            }

                            const m00 = td * te;
                            const m01 = td * td * te;
                            const m02 = td * te * te;

                            const m10 = -se * td - sd * te;
                            const m11 = -se * td * td - 2 * sd * te * td;
                            const m12 = -sd * te * te - 2 * se * td * te;

                            const m20 = sd * se;
                            const m21 = te * sd * sd + 2 * se * td * sd;
                            const m22 = td * se * se + 2 * sd * te * se;

                            const m31 = -sd * sd * se;
                            const m32 = -sd * se * se;

                            F.set(
                                m00, m01, m02, 1,
                                m10, m11, m12, 0,
                                m20, m21, m22, 0,
                                  0, m31, m32, 0,
                            );

                            M = mult4x4Fast(F.elements, MI3.elements);

                            break;
                        }
                        case CubicType.CUSP2:
                        {
                            let tl = d3;
                            let sl = 3 * d2;
                            const l = Math.sqrt(tl * tl + sl * sl);
                            tl /= l;
                            sl /= l;

                            const ratio = tl / sl;

                            if (this.subdivideSegment(segment, j, vector, i, ratio, -1))
                            {
                                this.segments[i].splice(j, 1);
                                j--;
                                continue;
                            }

                            const m00 = tl;
                            const m01 = tl * tl * tl;
                            const m10 = -sl;
                            const m11 = -3 * sl * tl * tl;
                            const m21 = 3 * sl * sl * tl;
                            const m31 = -sl * sl * sl;

                            F.set(
                                m00, m01, 1, 1,
                                m10, m11, 0, 0,
                                  0, m21, 0, 0,
                                  0, m31, 0, 0,
                            );

                            M = mult4x4Fast(F.elements, MI3.elements);

                            break;
                        }
                        case CubicType.QUADRATIC:
                        case CubicType.LINE:
                            break;
                    }
                    // ---

                    let k1: number;
                    let l1: number;
                    let m1: number;

                    let k2: number;
                    let l2: number;
                    let m2: number;

                    let k3: number;
                    let l3: number;
                    let m3: number;

                    let k4: number;
                    let l4: number;
                    let m4: number;

                    // --- calculate MI3 * F and get k, l and m
                    if (cubicType === CubicType.QUADRATIC)
                    {
                        k1 = 0;
                        l1 = 0;
                        m1 = 0;

                        k2 = -QUAD_K2;
                        l2 = 0;
                        m2 = QUAD_K2;

                        k3 = -QUAD_K3;
                        l3 = -QUAD_L3;
                        m3 = QUAD_K3;

                        k4 = -1;
                        l4 = -1;
                        m4 = 1;
                    }
                    else if (cubicType === CubicType.LINE)
                    {
                        rows.push(
                            [
                                [segment.x1, segment.y1, 0, 0, 0],
                                [segment.x2, segment.y2, 0, 0, 0],
                            ]
                        );

                        continue;
                    }
                    else
                    {
                        k1 = M[0];
                        l1 = M[1];
                        m1 = M[2];

                        k2 = M[4];
                        l2 = M[5];
                        m2 = M[6];

                        k3 = M[8];
                        l3 = M[9];
                        m3 = M[10];

                        k4 = M[12];
                        l4 = M[13];
                        m4 = M[14];
                    }

                    // The implicit function is only defined up to an overall sign.
                    // Flip (k, l) consistently for the whole segment so that the
                    // region between the curve and its chord P0-P3 is kept
                    // (f = k^3 - l*m <= 0) and the control-polygon cap is discarded.
                    {
                        const km = (k1 + k4) * 0.5;
                        const lm = (l1 + l4) * 0.5;
                        const mm = (m1 + m4) * 0.5;

                        if (km * km * km - lm * mm > 0)
                        {
                            k1 = -k1;
                            k2 = -k2;
                            k3 = -k3;
                            k4 = -k4;

                            l1 = -l1;
                            l2 = -l2;
                            l3 = -l3;
                            l4 = -l4;
                        }
                    }

                    rows.push(
                        [
                            [segment.x1,   segment.y1,   k1, l1, m1],
                            [segment.cx1!, segment.cy1!, k2, l2, m2],
                            [segment.cx2!, segment.cy2!, k3, l3, m3],
                            [segment.x2,   segment.y2,   k4, l4, m4],
                        ]
                    );
                    // ---

                    continue;
                }
            }

            {
                const row: VectorGeometryRow[] = [];

                for (let j = 0; j < vector.length; j++)
                {
                    const segment = vector[j];

                    row.push([segment.x1, segment.y1, 0, 0, 0]);
                    row.push([segment.x2, segment.y2, 0, 0, 0]);
                }

                rows.push(row);
            }

        }

        return rows;
    }
}



const COMPONENT_COUNT = 5;

export function triangulateVectorGeometryFromData(data: VectorGeometryRow[][]): [vertices: number[], len: number]
{
    const stack1 = new ReservableStack<VectorGeometryRow>(0);
    const stack2 = new ReservableStack<VectorGeometryRow>(0);
    const vertices = new Array<number>();

    for (let i = 0; i < data.length; i++)
    {
        const _data = data[i];
        stack1.takeOverFromArray(_data);

        // let's hope the branch predictor fail results
        // in less performance loss than a redundant allocation
        if (stack2.maxSize < _data.length)
            stack2.setSize(_data.length);

        stack2.clear();

        const top = stack1.pop()!;

        while (!stack1.isEmpty())
        {
            stack2.push(stack1.pop()!);

            if (stack1.peek() === null) break;

            const p2 = stack2.peek()!;
            const p3 = stack1.peek()!;

            if (top[0] === p2[0] && top[1] === p2[1]) continue;
            if (top[0] === p3[0] && top[1] === p3[1]) continue;
            if (p2[0] === p3[0] && p2[1] === p3[1]) continue;

            vertices.push(
                top[0], top[1], top[2], top[3], top[4],
                p2[0], p2[1], p2[2], p2[3], p2[4],
                p3[0], p3[1], p3[2], p3[3], p3[4],
            );
        }
    }

    return [vertices, vertices.length / COMPONENT_COUNT];
}
